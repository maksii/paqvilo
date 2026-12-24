/*
 * Local compatibility runtime for native Power Pages basic/advanced forms:
 * ASP.NET client validation (WebUIValidation.js semantics: Page_Validators,
 * Page_ClientValidate, ValidatorEnable, ValidatorOnChange, ...), WebForms
 * postback entry points (WebForm_DoPostBackWithOptions, __doPostBack,
 * WebForm_FireDefaultButton, WebForm_OnSubmit) and the crmentityformview.js
 * helpers (setIsDirty, clearIsDirty, disableButtons, scrollToAndFocus, ...).
 * A "postback" of a rendered native form is submitted as JSON to the local form
 * service; the outcome (message, redirect, step) follows the exported settings.
 * This file is loaded synchronously before the form markup, like the native
 * WebResource.axd/ScriptResource.axd scripts.
 */
(() => {
  'use strict';
  if (globalThis.__ppWebFormsRuntime) return;
  globalThis.__ppWebFormsRuntime = true;
  const w = globalThis;
  const chooseLazily = (condition, yes, no) => {
    if (condition()) return yes();
    return no();
  };

  // ---- WebUIValidation.js
  w.Page_ValidationVer = '125';
  w.Page_IsValid = true;
  w.Page_BlockSubmit = false;
  w.Page_InvalidControlToBeFocused = null;
  w.Page_TextTypes =
    /^(text|password|file|search|tel|url|email|number|range|color|datetime|date|month|week|time|datetime-local)$/i;
  w.ValidatorUpdateDisplay = function (val) {
    if (typeof val.display === 'string') {
      if (val.display === 'None') return;
      if (val.display === 'Dynamic') {
        val.style.display = val.isvalid ? 'none' : 'inline';
        return;
      }
    }
    val.style.visibility = val.isvalid ? 'hidden' : 'visible';
  };
  w.ValidatorUpdateIsValid = function () {
    w.Page_IsValid = w.AllValidatorsValid(w.Page_Validators);
  };
  w.AllValidatorsValid = function (validators) {
    if (validators !== undefined && validators != null)
      for (let i = 0; i < validators.length; i++) if (!validators[i].isvalid) return false; // NOSONAR: array-like or mutated collection, index loop kept
    return true;
  };
  w.ValidatorHookupControlID = function (controlID, val) {
    if (typeof controlID !== 'string') return;
    const control = document.getElementById(controlID);
    if (control != null) w.ValidatorHookupControl(control, val);
    else {
      val.isvalid = true;
      val.enabled = false;
    }
  };
  // WebUIValidation.js hooks through the inline on<event> property, which jQuery's .trigger also calls.
  // An inline handler that is already set runs first, and its return value is kept.
  function hookValidationEvent(control, eventType) {
    const property = 'on' + eventType;
    const previous = control[property];
    control[property] = function (event) {
      const result = typeof previous === 'function' ? previous.call(this, event) : undefined;
      w.ValidatorOnChange(event);
      return result;
    };
  }
  w.ValidatorHookupControl = function (control, val) {
    if (typeof control.tagName !== 'string') return;
    if (control.tagName !== 'INPUT' && control.tagName !== 'TEXTAREA' && control.tagName !== 'SELECT') {
      for (let i = 0; i < control.childNodes.length; i++) w.ValidatorHookupControl(control.childNodes[i], val); // NOSONAR: array-like or mutated collection, index loop kept
      return;
    }
    if (control.Validators === undefined) {
      control.Validators = [];
      hookValidationEvent(control, control.type === 'radio' ? 'click' : 'change');
    }
    // Several forms on one page each run ValidatorOnLoad; hook a validator once.
    if (!control.Validators.includes(val)) control.Validators[control.Validators.length] = val;
  };
  w.ValidatorGetValue = function (id) {
    const control = document.getElementById(id);
    if (!control) return '';
    if (typeof control.value === 'string' && control.tagName !== 'SPAN' && control.tagName !== 'TABLE')
      return control.value;
    return w.ValidatorGetValueRecursive(control);
  };
  w.ValidatorGetValueRecursive = function (control) {
    if (
      typeof control.value === 'string' &&
      (control.type !== 'radio' || control.checked === true) &&
      control.tagName !== 'SPAN' &&
      control.tagName !== 'TABLE'
    )
      return control.value;
    /* NOSONAR */ for (let i = 0; i < control.childNodes.length; i++) {
      const value = w.ValidatorGetValueRecursive(control.childNodes[i]);
      if (value !== '') return value;
    }
    return '';
  };
  w.Page_ClientValidate = function (validationGroup) {
    w.Page_InvalidControlToBeFocused = null;
    if (w.Page_Validators === undefined) return true;
    for (let i = 0; i < w.Page_Validators.length; i++) w.ValidatorValidate(w.Page_Validators[i], validationGroup, null); // NOSONAR: array-like or mutated collection, index loop kept
    w.ValidatorUpdateIsValid();
    w.ValidationSummaryOnSubmit(validationGroup);
    w.Page_BlockSubmit = !w.Page_IsValid;
    if (!w.Page_IsValid) {
      // crmentityformview.js focuses the first summary link of an invalid form.
      const link = document.querySelector('.validation-summary a');
      if (link) setTimeout(() => link.focus(), 0);
    }
    return w.Page_IsValid;
  };
  w.ValidatorCommonOnSubmit = function () {
    w.Page_InvalidControlToBeFocused = null;
    const result = !w.Page_BlockSubmit;
    w.Page_BlockSubmit = false;
    return result;
  };
  w.ValidatorEnable = function (val, enable) {
    val.enabled = enable !== false;
    w.ValidatorValidate(val);
    w.ValidatorUpdateIsValid();
  };
  w.ValidatorOnChange = function (event) {
    w.Page_InvalidControlToBeFocused = null;
    const target = event?.target ?? event?.srcElement;
    const validators = target?.Validators ?? [];
    for (let i = 0; i < validators.length; i++) w.ValidatorValidate(validators[i], null, event); // NOSONAR: array-like or mutated collection, index loop kept
    w.ValidatorUpdateIsValid();
  };
  w.ValidatorValidate = function (val, validationGroup, event) {
    val.isvalid = true;
    if ((val.enabled === undefined || val.enabled !== false) && w.IsValidationGroupMatch(val, validationGroup)) {
      if (typeof val.evaluationfunction === 'function') {
        val.isvalid = val.evaluationfunction(val);
        if (
          !val.isvalid &&
          w.Page_InvalidControlToBeFocused == null &&
          typeof val.focusOnError === 'string' &&
          val.focusOnError === 't'
        )
          w.ValidatorSetFocus(val, event);
      }
    }
    w.ValidatorUpdateDisplay(val);
  };
  w.ValidatorSetFocus = function (val) {
    const control = typeof val.controltovalidate === 'string' ? document.getElementById(val.controltovalidate) : null;
    if (control && typeof control.focus === 'function') {
      control.focus();
      w.Page_InvalidControlToBeFocused = control;
    }
  };
  w.IsValidationGroupMatch = function (control, validationGroup) {
    if (validationGroup === undefined || validationGroup == null) return true;
    const controlGroup = typeof control.validationGroup === 'string' ? control.validationGroup : '';
    return controlGroup === validationGroup;
  };
  w.ValidatorOnLoad = function () {
    if (w.Page_Validators === undefined) return;
    /* NOSONAR */ for (let i = 0; i < w.Page_Validators.length; i++) {
      const val = w.Page_Validators[i];
      if (typeof val.evaluationfunction === 'string') val.evaluationfunction = w[val.evaluationfunction];
      if (typeof val.isvalid === 'string') val.isvalid = val.isvalid !== 'False';
      else val.isvalid = true;
      if (typeof val.enabled === 'string') val.enabled = val.enabled !== 'False';
      if (typeof val.controltovalidate === 'string') w.ValidatorHookupControlID(val.controltovalidate, val);
      if (typeof val.controlhookup === 'string') w.ValidatorHookupControlID(val.controlhookup, val);
    }
    w.Page_ValidationActive = true;
  };
  w.ValidatorTrim = function (value) {
    const match = /^\s*(\S+(\s+\S+)*)\s*$/.exec(String(value ?? ''));
    return match == null ? '' : match[1];
  };
  w.RequiredFieldValidatorEvaluateIsValid = function (val) {
    return w.ValidatorTrim(w.ValidatorGetValue(val.controltovalidate)) !== w.ValidatorTrim(val.initialvalue ?? '');
  };
  w.RegularExpressionValidatorEvaluateIsValid = function (val) {
    const value = w.ValidatorGetValue(val.controltovalidate);
    if (w.ValidatorTrim(value).length === 0) return true;
    const matches = new RegExp(val.validationexpression).exec(value);
    return matches != null && value === matches[0];
  };
  w.CustomValidatorEvaluateIsValid = function (val) {
    let value = '';
    if (typeof val.controltovalidate === 'string') {
      value = w.ValidatorGetValue(val.controltovalidate);
      if (
        w.ValidatorTrim(value).length === 0 &&
        (typeof val.validateemptytext !== 'string' || val.validateemptytext !== 'true')
      )
        return true;
    }
    const args = { Value: value, IsValid: true };
    if (typeof val.clientvalidationfunction === 'string' && typeof w[val.clientvalidationfunction] === 'function')
      w[val.clientvalidationfunction](val, args);
    return args.IsValid;
  };
  /* NOSONAR: mixed return values are part of the contract */ w.ValidatorConvert = function (op, dataType) {
    if (dataType === 'Integer') return /^\s*[-+]?\d+\s*$/.test(op) ? Number.parseInt(op, 10) : null;
    if (dataType === 'Double' || dataType === 'Currency') {
      const number = Number(String(op).replaceAll(',', ''));
      return Number.isFinite(number) ? number : null;
    }
    if (dataType === 'Date') {
      const date = new Date(op);
      return Number.isNaN(date.getTime()) ? null : date.getTime();
    }
    return String(op);
  };
  w.ValidatorCompare = function (operand1, operand2, operator, val) {
    const dataType = val.type || 'String';
    const op1 = w.ValidatorConvert(operand1, dataType);
    if (op1 == null) return false;
    if (operator === 'DataTypeCheck') return true;
    const op2 = w.ValidatorConvert(operand2, dataType);
    if (op2 == null) return true;
    switch (operator) {
      case 'NotEqual':
        return op1 !== op2;
      case 'GreaterThan':
        return op1 > op2;
      case 'GreaterThanEqual':
        return op1 >= op2;
      case 'LessThan':
        return op1 < op2;
      case 'LessThanEqual':
        return op1 <= op2;
      default:
        return op1 === op2;
    }
  };
  w.CompareValidatorEvaluateIsValid = function (val) {
    const value = w.ValidatorGetValue(val.controltovalidate);
    if (w.ValidatorTrim(value).length === 0) return true;
    let compareTo = '';
    if (typeof val.controltocompare === 'string' && document.getElementById(val.controltocompare))
      compareTo = w.ValidatorGetValue(val.controltocompare);
    else if (typeof val.valuetocompare === 'string') compareTo = val.valuetocompare;
    return w.ValidatorCompare(value, compareTo, val.operator, val);
  };
  w.RangeValidatorEvaluateIsValid = function (val) {
    const value = w.ValidatorGetValue(val.controltovalidate);
    if (w.ValidatorTrim(value).length === 0) return true;
    return (
      w.ValidatorCompare(value, val.minimumvalue, 'GreaterThanEqual', val) &&
      w.ValidatorCompare(value, val.maximumvalue, 'LessThanEqual', val)
    );
  };
  w.ValidationSummaryOnSubmit = function (validationGroup) {
    if (w.Page_ValidationSummaries === undefined) return;
    /* NOSONAR */ for (let i = 0; i < w.Page_ValidationSummaries.length; i++) {
      const summary = w.Page_ValidationSummaries[i];
      if (!summary) continue;
      summary.style.display = 'none';
      if (!w.Page_IsValid && w.IsValidationGroupMatch(summary, validationGroup)) renderValidationSummary(summary);
    }
  };
  function renderValidationSummary(summary) {
    if (summary.showsummary === 'False') return;
    summary.style.display = '';
    const mode = typeof summary.displaymode === 'string' ? summary.displaymode : 'BulletList';
    const [headerSep, first, pre, post, end] = chooseLazily(
      () => mode === 'List',
      () => ['<br>', '', '', '<br>', ''],
      () =>
        chooseLazily(
          () => mode === 'SingleParagraph',
          () => [' ', '', '', ' ', '<br>'],
          () => ['', '<ul>', '<li>', '</li>', '</ul>'],
        ),
    );
    let html = typeof summary.headertext === 'string' ? summary.headertext + headerSep : '';
    html += first;
    /* NOSONAR */ for (let j = 0; j < w.Page_Validators.length; j++)
      if (!w.Page_Validators[j].isvalid && typeof w.Page_Validators[j].errormessage === 'string')
        html += pre + w.Page_Validators[j].errormessage + post;
    html += end;
    summary.innerHTML = html;
    w.scrollTo(0, 0);
  }
  w.ValidatorOnSubmit = function () {
    return w.Page_ValidationActive ? w.ValidatorCommonOnSubmit() : true;
  };

  // ---- crmentityformview.js helpers
  w.setIsDirty = function (id) {
    const control = document.getElementById(id);
    if (control && !control.classList.contains('dirty')) control.className = `${control.className} dirty`;
    w.__ppFormDirty = true;
  };
  w.isDirty = function () {
    return Boolean(w.__ppFormDirty);
  };
  w.clearIsDirty = function () {
    w.__ppFormDirty = false;
    for (const node of document.querySelectorAll('.dirty')) node.classList.remove('dirty');
  };
  w.disableButtons = function () {
    for (const input of document.querySelectorAll(
      '.crmEntityFormView input[type="submit"], .crmEntityFormView input[type="button"]',
    )) {
      input.disabled = true;
      input.__ppDisabledBySubmit = true;
    }
  };
  w.scrollToAndFocus = function (labelId, controlId) {
    const label = document.getElementById(labelId);
    const control = document.getElementById(controlId);
    (label || control)?.scrollIntoView?.({ block: 'center' });
    if (control && typeof control.focus === 'function') control.focus();
  };
  // The validation summary's captcha link (the platform's spelling) scrolls to the captcha control.
  w.scrollToAndFocusCapatch = function () {
    const captcha = document.getElementById('captcha') || document.querySelector('.RadCaptcha');
    captcha?.scrollIntoView?.({ block: 'center' });
    captcha?.querySelector?.('input[type=text]')?.focus();
  };
  w.setFocus = function (controlId) {
    document.getElementById(controlId)?.focus?.();
  };
  w.LengthError = function (control) {
    return !(control && control.maxLength > 0 && control.value.length > control.maxLength);
  };
  w.LimitInput = function (control) {
    const max = Number(control?.exMaxLen ?? control?.maxLength ?? 0);
    if (max > 0 && control.value.length > max) control.value = control.value.slice(0, max);
    return true;
  };
  w.LimitPaste = w.LimitInput;
  w.launchUrl = function (value) {
    if (value) w.open(/^https?:/i.test(value) ? value : `http://${value}`, '_blank');
  };
  w.launchEmail = function (value) {
    if (value) w.location.href = `mailto:${value}`;
  };
  w.validateUrlInput = function () {
    return true;
  };
  w.uppercaseTickerSymbol = function (control) {
    if (control) control.value = control.value.toUpperCase();
  };

  // ---- WebForms.js postback
  w.WebForm_PostBackOptions = function (
    eventTarget,
    eventArgument,
    validation,
    validationGroup,
    actionUrl,
    trackFocus,
    clientSubmit,
  ) {
    this.eventTarget = eventTarget;
    this.eventArgument = eventArgument;
    this.validation = validation;
    this.validationGroup = validationGroup;
    this.actionUrl = actionUrl;
    this.trackFocus = trackFocus;
    this.clientSubmit = clientSubmit;
  };
  w.WebForm_DoPostBackWithOptions = function (options) {
    let valid = true;
    if (options.validation && typeof w.Page_ClientValidate === 'function')
      valid = w.Page_ClientValidate(options.validationGroup);
    if (valid && options.clientSubmit) w.__doPostBack(options.eventTarget, options.eventArgument);
    else if (!valid) restoreButtons();
  };
  w.WebForm_OnSubmit = function () {
    return typeof w.ValidatorOnSubmit !== 'function' || w.ValidatorOnSubmit() !== false;
  };
  w.WebForm_FireDefaultButton = function (event, target) {
    if (event.keyCode === 13 && !(event.target && /^(TEXTAREA|A|BUTTON)$/i.test(event.target.tagName))) {
      const button = document.getElementById(target);
      if (button?.click !== undefined) {
        button.click();
        event.cancelBubble = true;
        if (event.stopPropagation) event.stopPropagation();
        return false;
      }
    }
    return true;
  };
  // The server marks native form wrappers with a <!--pp-native-form--> comment before them;
  // the page adopts the wrapper here and drops the comment the platform markup does not carry.
  const nativeForms = new Set();
  const adoptNativeForms = () => {
    const comments = document.createNodeIterator(document.documentElement ?? document, NodeFilter.SHOW_COMMENT);
    const found = [];
    for (let comment = comments.nextNode(); comment; comment = comments.nextNode())
      if (comment.data === 'pp-native-form') found.push(comment);
    for (const comment of found) {
      if (comment.nextElementSibling) nativeForms.add(comment.nextElementSibling);
      comment.remove();
    }
  };
  const nativeFormOf = (node) => {
    adoptNativeForms();
    for (let current = node; current?.nodeType === 1; current = current.parentElement)
      if (nativeForms.has(current)) return current;
    return null;
  };
  const firstNativeForm = () => {
    adoptNativeForms();
    return [...nativeForms].find((node) => node.isConnected) ?? null;
  };
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', adoptNativeForms, { once: true });
  else adoptNativeForms();
  w.__doPostBack = function (eventTarget, eventArgument) {
    const buttons = [...document.querySelectorAll('input, button')];
    // Multiple native controls share button IDs; the full WebForms name identifies
    // the component that owns this postback.
    const button =
      buttons.find((node) => node.name === eventTarget) ??
      buttons.find((node) => node.id === String(eventTarget).split('$').pop());
    const form = nativeFormOf(button) ?? findFormFromTarget(eventTarget);
    if (!form) {
      // A postback without a rendered native form (for example an authored
      // copy of the native button) re-renders the page natively.
      console.info('Local postback has no rendered native form; reloading the page.');
      location.reload();
      return;
    }
    let action = 'submit';
    if (String(eventTarget).endsWith('PreviousButton')) action = 'previous';
    else if (String(eventTarget).endsWith('DeleteButton')) action = 'delete';
    else if (String(eventTarget).endsWith('DeactivateButton')) action = 'deactivate';
    else if (String(eventTarget).endsWith('ActivateButton')) action = 'activate';
    void submitNativeForm(form, action, button, eventArgument, String(eventTarget));
  };
  function findFormFromTarget(eventTarget) {
    const control =
      /\$(EntityFormControl_[0-9a-f]{32}|WebFormControl_[0-9a-f]{32}|EntityFormControl|WebFormControl)\$/i.exec(
        String(eventTarget),
      )?.[1];
    return control
      ? (nativeFormOf(document.getElementById(control)) ?? document.getElementById(control))
      : firstNativeForm();
  }
  function restoreButtons() {
    for (const input of document.querySelectorAll('input')) {
      if (!input.__ppDisabledBySubmit) continue;
      input.disabled = false;
      input.__ppDisabledBySubmit = false;
      if (input.__ppOriginalValue != null) input.value = input.__ppOriginalValue;
    }
  }
  // The attach-file control gives a waiting Submit back when an upload fails (fileuploadcontrol-compat.js).
  w.__ppRestoreButtons = restoreButtons;
  document.addEventListener(
    'click',
    (event) => {
      const button = event.target.closest?.('input[type="button"], input[type="submit"]');
      if (button && nativeFormOf(button) && button.__ppOriginalValue == null) button.__ppOriginalValue = button.value;
    },
    true,
  );

  // ---- local submission
  const configOf = (form) => {
    if (form.__ppConfig) return form.__ppConfig;
    const node = form.querySelector('script[type="application/json"][data-paqvilo-mirage-form-config]');
    form.__ppConfig = node ? JSON.parse(node.textContent) : null;
    return form.__ppConfig;
  };
  const readFile = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () =>
        resolve({
          name: file.name,
          type: file.type || 'application/octet-stream',
          size: file.size,
          content: String(reader.result).replace(/^data:[^,]*,/, ''), // NOSONAR: stringification is intentional here
        });
      reader.onerror = () => reject(reader.error); // NOSONAR: forward the native FileReader rejection value
      reader.readAsDataURL(file);
    });
  const radios = (field, element) => [
    ...document.querySelectorAll(`input[name="${CSS.escape(field.name)}"]`),
    ...(element?.querySelectorAll?.('input[type=radio]') ?? []),
  ];
  /**
   * Browsers post only enabled controls: a control that page script disabled
   * contributes no value, so the save leaves that column untouched.
   */
  function controlDisabled(field) {
    const element = document.getElementById(field.id);
    if (!element) return false;
    if (field.control === 'boolean-radio' || field.control === 'picklist-radio') {
      const inputs = radios(field, element);
      return inputs.length > 0 && inputs.every((input) => input.disabled);
    }
    return element.disabled === true;
  }
  // The picker exposes a typed DateOnly as a calendar day. Both form transports send the
  // round-trip control format to DateFormatValidator. Preserve direct script edits verbatim.
  function postedDate(element) {
    const value = element?.value;
    return value && value === element.__simTypedDay ? value + 'T00:00:00.0000000' : value || null;
  }
  function controlValue(field) {
    const element = document.getElementById(field.id);
    switch (field.control) {
      case 'lookup':
        return lookupControlValue(field, element);
      case 'checkbox':
        return element ? element.checked : null;
      case 'boolean-radio':
        return booleanRadioValue(field, element);
      case 'boolean-dropdown':
        return element?.value === '' || element == null ? null : element.value === '1' || element.value === 'true';
      case 'picklist-radio':
        return picklistRadioValue(element);
      case 'picklist':
        return element?.value === '' || element == null ? null : Number(element.value);
      case 'multiselect':
        return element?.value ? element.value : null;
      case 'number':
        return numberControlValue(element, field.decimalSeparator);
      case 'datetime':
        return postedDate(element);
      case 'richtext':
        return richTextControlValue(field, element);
      case 'pcf':
        // A mounted field component's hidden input holds its value as JSON; the form service decodes it
        // (lib/pcf-field-host.mjs nativeFieldPostedValue), as for the postback transport.
        return { pcfHiddenValue: element?.value ?? '' };
      default:
        // An empty text box saves as null (Dataverse stores no empty strings).
        return element?.value === '' || element == null ? null : element.value;
    }
  }
  function lookupControlValue(field, element) {
    const value = String(element?.value ?? '').trim();
    // A native dropdown stores the reference in its selected option rather
    // than the modal lookup's hidden id/entity-name pair.
    const entity = chooseLazily(
      () => element?.tagName === 'SELECT',
      () =>
        element.selectedOptions[0]?.dataset.entity ||
        chooseLazily(
          () => Object.keys(field.bindings ?? {}).length === 1,
          () => Object.keys(field.bindings)[0],
          () => '',
        ),
      () => document.getElementById(`${field.id}_entityname`)?.value || '',
    );
    // Native hidden lookups contribute an empty reference when the record
    // identity cannot be parsed or its entity name is absent. On an edit
    // that clears the reference; it does not become a malformed API bind.
    const valid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
    return { lookup: true, value: valid && entity ? value : '', entity };
  }
  function booleanRadioValue(field, element) {
    const checked = radios(field, element).find((input) => input.checked);
    return checked ? checked.value === '1' || checked.value === 'true' : null;
  }
  function picklistRadioValue(element) {
    const checked = element?.querySelector('input:checked');
    return checked ? Number(checked.value) : null;
  }
  function numberControlValue(element, decimalSeparator) {
    if (element?.value === '' || element == null) return null;
    const text = String(element.value);
    // Decimal and Money have no locale expando on their native markup. When a visitor enters a comma in a
    // comma-decimal locale, parse that edit in the selected locale. Keep previously accepted invariant dot input.
    const unmarkedSeparator = text.includes(',') ? decimalSeparator : '.';
    const decimal = (element.dataset.numberdecimalseparator ?? unmarkedSeparator) === ',' ? ',' : '.';
    // The server emits an invariant value even for a comma-decimal field. Use that value as
    // written when the browser still holds it, and parse edited text using the field's locale.
    const normalized = text === element.defaultValue && PLAIN_DECIMAL.test(text) ? text : numberText(text, decimal);
    // Only plain decimal text is a number. Anything else keeps the textbox text, so the native server
    // format validator rejects it without a write (JSON.stringify(NaN) would become null).
    const number = normalized !== null && PLAIN_DECIMAL.test(normalized) ? Number(normalized) : Number.NaN;
    return Number.isFinite(number) ? number : element.value;
  }
  const PLAIN_DECIMAL = /^[-+]?(\d+(\.\d*)?|\.\d+)$/;
  // A group separator is a number's separator only between two digits, so one at either end or two in a row is
  // left in the text and makes it null (not a number).
  const GROUP_BETWEEN_DIGITS = { '.': /(?<=\d)\.(?=\d)/g, ',': /(?<=\d),(?=\d)/g };
  function numberText(text, decimal) {
    const group = decimal === ',' ? '.' : ',';
    const grouped = text.replaceAll(/\s/g, '').replaceAll(GROUP_BETWEEN_DIGITS[group], '');
    return grouped.includes(group) ? null : grouped.replaceAll(decimal, '.');
  }
  function richTextControlValue(field, element) {
    // An untouched empty editor holds no value and an emptied one "": both save as null, as a form post does.
    if (!element?.value) return null;
    try {
      const html = JSON.parse(element.value);
      return html === '' ? null : html;
    } catch {
      throw new Error(`Invalid rich text value for ${field.name}`);
    }
  }
  // LiquidServerControl.OnItemSaved writes HtmlErrorValidationDiv into the
  // postback response: the message appears above the page content and the form
  // keeps its posted values.
  function showError(_form, message) {
    for (const previous of document.querySelectorAll('[data-pp-save-error]')) previous.remove();
    const div = document.createElement('div');
    div.className = 'alert alert-block alert-danger';
    div.dataset.ppSaveError = '';
    div.innerHTML = `<p class='text-danger'><span class='fa fa-exclamation-triangle' aria-hidden='true'></span> ${escapeHtml(message)} </p>`;
    document.body.prepend(div);
    if (typeof w.scrollTo === 'function') w.scrollTo(0, 0);
  }
  const escapeHtml = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  function showValidationErrors(form, errors) {
    const summary = form.querySelector('.validation-summary');
    if (!summary) {
      showError(form, errors.map((error) => error.message).join(' '));
      return;
    }
    // Server validation is a postback: the re-rendered form carries the posted values and the
    // server's summary (no role or style, focusable, a decorated heading and summary links).
    const config = configOf(form);
    restorePostedControls(form, preservePostedControls(form));
    if (config?.operation === 'create') postbackInsertRender(form);
    summary.replaceChildren();
    const heading = document.createElement('h2');
    heading.className = 'validation-header';
    heading.setAttribute('role', 'none');
    const icon = document.createElement('span');
    icon.setAttribute('role', 'presentation');
    icon.className = 'fa fa-info-circle';
    heading.append(icon, ` ${config?.summaryHeader || 'The form could not be submitted for the following reasons:'}`);
    summary.append(heading);
    const list = document.createElement('ul');
    list.setAttribute('role', 'presentation');
    for (const error of errors) {
      for (const validator of w.Page_Validators ?? []) {
        if (
          validator.controltovalidate === error.field &&
          (validator.errormessage === error.message || validator.errormessage?.includes(escapeHtml(error.message)))
        ) {
          validator.isvalid = false;
          w.ValidatorUpdateDisplay(validator);
          // A validator the server found invalid renders without a display style.
          validator.removeAttribute('style');
        }
      }
      const item = document.createElement('li');
      list.append(item);
      // An entry of the save itself, not of a field, has no link (lib/platform.mjs validationSummaryItem).
      if (!error.field) {
        item.textContent = error.message;
        continue;
      }
      const link = document.createElement('a');
      link.href = '#' + error.field + '_label';
      link.setAttribute(
        'onclick',
        `javascript:scrollToAndFocus(${JSON.stringify(error.field + '_label')},${JSON.stringify(error.field)});return false;`, // NOSONAR: intentional local script execution or generated handler
      );
      link.setAttribute('referencecontrolid', error.field);
      link.textContent = `${error.message} `;
      item.append(link);
    }
    summary.append(list);
    summary.removeAttribute('role');
    summary.removeAttribute('style');
    summary.setAttribute('tabindex', '0');
    w.ValidatorUpdateIsValid();
    list.querySelector('a')?.focus();
  }
  /** The close button of a message panel (messageCloseButton in lib/platform.mjs). */
  function messageCloseButton({ name, className = 'btn-close', dismiss = 'data-bs-dismiss' }) {
    const button = document.createElement('input');
    button.type = 'submit';
    button.name = name;
    button.value = 'x';
    button.id = 'btnCloseMessage';
    button.className = className;
    button.setAttribute(dismiss, 'alert');
    button.setAttribute('aria-label', 'close');
    button.style.borderStyle = 'none';
    button.addEventListener('click', () =>
      w.WebForm_DoPostBackWithOptions(new w.WebForm_PostBackOptions(button.name, '', true, '', '', false, false)),
    );
    return button;
  }
  function showSuccess(form, message, hide) {
    let panel = form.querySelector('#MessagePanel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'MessagePanel';
      const host = form.querySelector('#EntityFormPanel, #WebFormPanel');
      (host ?? form.firstElementChild)?.before?.(panel);
    }
    // The form configuration carries the Bootstrap 5 panel class and close button.
    const variant = configOf(form)?.messagePanel;
    panel.className =
      variant?.className ?? 'message alert alert-info success alert alert-success success alert alert-success';
    panel.setAttribute('role', 'alert');
    panel.replaceChildren();
    if (variant?.closeButton) panel.append(messageCloseButton(variant.closeButton));
    const label = document.createElement('span');
    label.id = 'MessageLabel';
    label.textContent = message;
    panel.append(label);
    panel.style.display = '';
    if (hide) for (const node of form.querySelectorAll('#EntityFormPanel, #WebFormPanel')) node.style.display = 'none';
  }
  // The hidden fields of a file or image column describe its chosen file, which a reload drops: kept without the file, an
  // image's change would read as a deletion at the next save.
  const describesChosenFile = (node) => Boolean(node.closest('.control')?.querySelector('input[name$="_input_file"]'));
  function preservePostedControls(form) {
    return [...form.querySelectorAll('input, select, textarea')]
      .filter((node) => node.id && !['file', 'submit', 'button'].includes(node.type) && !describesChosenFile(node))
      .map((node) => ({
        id: node.id,
        value: node.value,
        checked: node.checked,
        ...(node.multiple ? { selected: [...node.selectedOptions].map((option) => option.value) } : {}),
      }));
  }
  // Posted values come back as rendered values (value attributes) of the re-rendered form.
  function restorePostedControls(form, controls) {
    for (const control of controls ?? []) restorePostedControl(form, control);
  }
  function restorePostedControl(form, control) {
    const node = document.getElementById(control.id);
    if (!node || !form.contains(node)) return;
    node.value = control.value;
    if (node instanceof HTMLInputElement && !['checkbox', 'radio', 'file'].includes(node.type)) {
      if (control.value) node.setAttribute('value', control.value);
      else node.removeAttribute('value');
    }
    if (typeof control.checked === 'boolean') node.checked = control.checked;
    if (node.multiple && Array.isArray(control.selected))
      for (const option of node.options) option.selected = control.selected.includes(option.value);
  }
  // An insert form re-rendered by its postback: the view repeats its entity-form class and the
  // option sets' blank options lose their "Select" label (the platform labels them on first render).
  function postbackInsertRender(form) {
    for (const view of form.querySelectorAll('.entity-form'))
      view.setAttribute('class', `${view.getAttribute('class')} entity-form`);
    for (const select of form.querySelectorAll('select.picklist')) {
      const blank = select.options[0];
      if (blank?.value !== '') continue;
      blank.removeAttribute('label');
      blank.removeAttribute('aria-label');
      blank.textContent = '';
    }
  }
  function showSaveFailure(form, message, markup) {
    let panel = form.querySelector('#MessagePanel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'MessagePanel';
      form.prepend(panel);
    }
    panel.className = 'message alert alert-danger';
    panel.setAttribute('role', 'alert');
    const label = document.createElement('span');
    label.id = 'MessageLabel';
    // The shapes of formErrorPanel (lib/form-error-presentation.mjs).
    if (markup === 'paragraph') {
      const paragraph = document.createElement('p');
      paragraph.textContent = message;
      label.append(paragraph);
    } else if (markup) label.textContent = message;
    else
      label.innerHTML = `<p class="text-danger"><span class="fa fa-exclamation-triangle" aria-hidden="true"></span> ${escapeHtml(message)}</p>`;
    const close = markup ? null : configOf(form)?.errorCloseButton;
    panel.replaceChildren(...(close ? [messageCloseButton(close)] : []), label);
    panel.style.display = '';
  }
  // The page's local verification token first: the platform makes no token request for a postback;
  // shell.getTokenDeferred (which may fetch /_layout/tokenhtml) is the fallback.
  function postbackToken() {
    return new Promise((resolve) => {
      if (w.__portalSimulation?.postbackToken) return resolve(w.__portalSimulation.postbackToken);
      const deferred = w.shell?.getTokenDeferred?.();
      if (deferred?.done) deferred.done(resolve);
      else if (deferred?.then) deferred.then(resolve);
      else resolve(document.querySelector('input[name="__RequestVerificationToken"]')?.value);
    });
  }
  function viewStateKey(outer) {
    const value = [...outer.elements].find((node) => node.name === '__VIEWSTATE')?.value ?? '';
    if (!value.startsWith('/wE')) return null;
    try {
      const state = JSON.parse(atob(value.slice(3)));
      return state?.v === 1 && typeof state.k === 'string' && state.k ? state.k : null;
    } catch {
      return null;
    }
  }
  function prepareNativePostback(form) {
    const outer = serverForm(form);
    if (!outer) throw new Error('Native postback requires its page form.');
    const target = postbackTarget(form);
    if (target.origin !== location.origin) throw new Error('Native postback must use this portal origin.');
    // Files post with the page only through a multipart form (the attach-file control's form).
    if (
      outer.enctype !== 'multipart/form-data' &&
      [...form.querySelectorAll('input[type="file"]')].some((input) => input.files?.length)
    )
      throw new Error('Native URLencoded file submission is not supported.');
    return { outer, target, token: postbackToken() };
  }
  function completeNativePostback(pending, tokenValue, button, eventArgument, eventTarget) {
    const { outer, target } = pending;
    const hidden = (name, value) => {
      const existing = [...outer.elements].filter((node) => node.name === name);
      if (existing.length > 1) throw new Error('Ambiguous native postback control.');
      const input = existing[0] ?? document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value ?? '';
      if (!existing.length) outer.append(input);
    };
    // A WebForms submit button (an auto-generated step's Next) is the submitter: it posts its
    // own name=value pair with an empty __EVENTTARGET, as the browser would.
    const submitter =
      button?.type === 'submit' && button.name && (!eventTarget || eventTarget === button.name) ? button : null;
    hidden('__EVENTTARGET', submitter ? '' : eventTarget || button?.name);
    if (submitter) {
      const control = document.createElement('input');
      control.type = 'hidden';
      control.name = submitter.name;
      control.value = submitter.value;
      outer.append(control);
    }
    hidden('__EVENTARGUMENT', eventArgument);
    // A page whose __VIEWSTATE carries the anti-forgery key (lib/native-postback.mjs
    // nativeViewStateKey) posts its own fields only, as native postbacks do.
    if (!viewStateKey(outer)) hidden('__RequestVerificationToken', tokenValue);
    outer.method = 'POST';
    // A form with the attach-file control keeps its multipart encoding (the files post with the page).
    if (outer.enctype !== 'multipart/form-data') outer.enctype = 'application/x-www-form-urlencoded';
    outer.action = target.href;
    outer.addEventListener(
      'formdata',
      ({ formData }) => {
        for (const input of outer.elements) {
          if (!input.__simTypedDay || formData.get(input.name) !== input.__simTypedDay) continue;
          if (formData.getAll(input.name).length === 1) formData.set(input.name, postedDate(input));
        }
      },
      { once: true },
    );
    HTMLFormElement.prototype.submit.call(outer);
  }
  /* NOSONAR */ function appendSubmittedField(config, field, values) {
    if (field.readOnly || controlDisabled(field)) return;
    const value = controlValue(field);
    if (value && typeof value === 'object' && value.lookup) {
      const binding = value.entity ? field.bindings?.[value.entity] : null;
      if (!value.value) {
        if (config.operation === 'update' || field.bindAlways)
          for (const entry of Object.values(field.bindings ?? {})) values[`${entry.navigation}@odata.bind`] = null;
        return;
      }
      if (!binding) throw new Error(`The lookup navigation mapping is unresolved for ${field.name}.`);
      values[`${binding.navigation}@odata.bind`] = `/${binding.entitySet}(${encodeURIComponent(value.value)})`;
      return;
    }
    if (value === null && config.operation !== 'update') return;
    values[field.name] = value;
  }
  function submittedFormValues(config) {
    const values = {};
    for (const field of config.fields ?? []) appendSubmittedField(config, field, values);
    return values;
  }
  // A refused answer spends its challenge: the refusal carries the next one, which replaces the rendered challenge.
  function renewFixtureCaptcha(form, errors) {
    const challenge = errors.find((error) => error?.field === 'captcha' && error.challenge)?.challenge;
    const input = form.querySelector('[data-pp-captcha-challenge]');
    const answer = form.querySelector('[data-pp-captcha-answer]');
    if (!challenge || !input || !answer) return;
    input.value = String(challenge.id ?? '');
    const label = answer.id ? form.querySelector('label[for="' + CSS.escape(answer.id) + '"]') : null;
    if (label) label.textContent = String(challenge.prompt ?? '');
    answer.value = '';
  }
  function handleNativeResponse(form, config, response, result) {
    if (!response.ok) {
      if (Array.isArray(result.error?.validationErrors) && result.error.validationErrors.length) {
        renewFixtureCaptcha(form, result.error.validationErrors);
        restoreButtons();
        showValidationErrors(form, result.error.validationErrors);
        return;
      }
      if (result.postback?.type === 'error') {
        handleNativePostbackError(form, config, result.postback);
        return;
      }
      throw new Error(result.error?.message || result.Message || result.message || 'Save failed');
    }
    completeNativeSubmission(form, config, result);
  }
  function handleNativePostbackError(form, config, postback) {
    const target = postbackTarget(form);
    if (target.origin !== location.origin) throw new Error('Native postback must use this portal origin.');
    sessionStorage.setItem(
      `paqvilo-mirage:form-success:${target.pathname}${target.search}`,
      JSON.stringify({
        form: form.id,
        error: postback.message,
        errorMarkup: postback.markup,
        controls: preservePostedControls(form),
        insert: config.operation === 'create',
      }),
    );
    if (target.href === location.href) location.reload();
    else location.assign(target.href);
  }
  function completeNativeSubmission(form, config, result) {
    const outcome = result.outcome ?? {};
    const idInput = form.querySelector("input[type=hidden][id$='_EntityID']");
    if (idInput && result.recordId) idInput.value = result.recordId;
    form.dispatchEvent(new CustomEvent('sim:saved', { bubbles: true, detail: result }));
    if (outcome.type === 'redirect' || outcome.type === 'step') {
      location.assign(outcome.url);
      return;
    }
    const message = outcome.message || 'Submission completed successfully.';
    // Native success is a postback: the page or modal frame re-renders at the
    // WebForms form's action (scripts may change it) with the message.
    const target = postbackTarget(form);
    // A form that stays visible re-renders with its posted values, like the platform postback.
    const hideForm = outcome.hideForm !== false;
    sessionStorage.setItem(
      `paqvilo-mirage:form-success:${target.pathname}${target.search}`,
      JSON.stringify({
        id: result.recordId || '',
        name: result.name ?? '',
        message,
        hideForm,
        form: form.id,
        ...(hideForm ? {} : { controls: preservePostedControls(form), insert: config.operation === 'create' }),
      }),
    );
    if (target.href === location.href) location.reload();
    else location.assign(target.href);
  }
  // The file and image columns the visitor changed: the chosen file, or a deletion marked by the upload script
  // (crmentityformview-compat.js) in the column's hidden fields.
  async function submittedFileColumns(form) {
    const columns = [];
    for (const input of form.querySelectorAll('input[type="file"][name$="_input_file"]:not(:disabled)')) {
      const wireName = input.name.slice(0, -'_input_file'.length);
      const field = wireName.slice(wireName.lastIndexOf('$') + 1);
      const hidden = (suffix) => form.querySelector(`input[name="${CSS.escape(wireName + suffix)}"]`)?.value;
      // A file input of the page's own markup has no hidden fields of a column.
      if (hidden('hidden_file_change') === undefined && hidden('hidden_image_change') === undefined) continue;
      const [file] = input.files ?? [];
      if (file) columns.push({ field, operation: 'upload', ...(await readFile(file)) });
      else if (
        hidden('hidden_file_change') === 'delete' ||
        (hidden('hidden_image_change') === 'true' && !hidden('hidden'))
      )
        columns.push({ field, operation: 'delete' });
    }
    return columns;
  }
  // The ids of the files the attach-file control has uploaded: its input is empty by then.
  function uploadedAttachments(form) {
    try {
      const ids = JSON.parse(form.querySelector('#AttachFile_HiddenField_AnnotationIds')?.value || '[]');
      return Array.isArray(ids) ? ids : [];
    } catch {
      return [];
    }
  }
  function fixtureCaptchaProof(form) {
    const challengeId = form.querySelector('[data-pp-captcha-challenge]')?.value;
    const answer = form.querySelector('[data-pp-captcha-answer]')?.value;
    return challengeId ? { challengeId, answer } : undefined;
  }
  async function submitNativeForm(form, action, button, eventArgument = '', eventTarget = '') {
    const config = configOf(form);
    if (!config) return;
    try {
      if (config.transport === 'postback') {
        const pending = prepareNativePostback(form);
        const tokenValue = await pending.token;
        completeNativePostback(pending, tokenValue, button, eventArgument, eventTarget);
        return;
      }
      const values = action === 'submit' ? submittedFormValues(config) : {};
      const attachments = [];
      if (action === 'submit')
        for (const input of form.querySelectorAll(
          'input[type="file"][data-pp-attach-file], input[type="file"]#AttachFile',
        ))
          for (const file of input.files ?? []) attachments.push(await readFile(file));
      const stagedAttachments = action === 'submit' ? uploadedAttachments(form) : [];
      const fileColumns = action === 'submit' ? await submittedFileColumns(form) : [];
      const tokenValue = await postbackToken();
      const response = await fetch(config.submitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', __RequestVerificationToken: tokenValue },
        body: JSON.stringify({
          recordId: form.querySelector("input[type=hidden][id$='_EntityID']")?.value || null,
          stepId: config.stepId ?? null,
          action,
          ...(button?.dataset?.ppActionIndex != null ? { actionIndex: Number(button.dataset.ppActionIndex) } : {}),
          values,
          attachments,
          ...(stagedAttachments.length ? { stagedAttachments } : {}),
          ...(fileColumns.length ? { fileColumns } : {}),
          captchaProofToken: fixtureCaptchaProof(form),
          query: Object.fromEntries(new URLSearchParams(location.search)),
          pageUrl: location.pathname + location.search,
        }),
      });
      const result = await response.json().catch(() => ({}));
      handleNativeResponse(form, config, response, result);
    } catch (error) {
      restoreButtons();
      showError(form, error.message);
    }
  }

  // The page's WebForms form (form#liquid_form, or form#content_form in modal documents).
  function serverForm(node) {
    const form = node?.closest?.('form');
    return form && /^(liquid_form|content_form)$/.test(form.id) ? form : null;
  }
  function postbackTarget(node) {
    const form = serverForm(node);
    try {
      return new URL(form?.getAttribute('action') || location.href, location.href);
    } catch {
      return new URL(location.href);
    }
  }
  // A browser submission of the WebForms form (implicit submission, an authored submit
  // button) is a postback on the platform. Native form buttons post through __doPostBack;
  // any other submission re-renders the page at the form action, as a postback that no
  // server control handles does.
  document.addEventListener(
    'submit',
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || !/^(liquid_form|content_form)$/.test(form.id) || event.defaultPrevented)
        return;
      event.preventDefault();
      const submitter = event.submitter;
      if (submitter && nativeFormOf(submitter) && (submitter.name || submitter.id)) {
        w.__doPostBack(submitter.name || submitter.id, '');
        return;
      }
      location.assign(postbackTarget(form).href);
    },
    false,
  );

  // Native success state after the local postback reload.
  function restoreNativeSuccess() {
    const key = `paqvilo-mirage:form-success:${location.pathname}${location.search}`;
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    sessionStorage.removeItem(key);
    try {
      const state = JSON.parse(saved);
      const form = (state.form && document.getElementById(state.form)) || firstNativeForm();
      if (!form) return;
      if (state.error) {
        restoreNativeFailure(form, state);
        return;
      }
      showSuccess(form, state.message, state.hideForm);
      restoreNativeSuccessControls(form, state);
      // Form.aspx and LiquidServerControl register this script after ItemSaved;
      // lookup create forms (?lookup=) post the created record instead.
      postNativeSuccess(state);
    } catch (error) {
      console.error('Invalid saved form completion state', error);
    }
  }
  function restoreNativeFailure(form, state) {
    restorePostedControls(form, state.controls);
    if (state.insert) postbackInsertRender(form);
    showSaveFailure(form, state.error, state.errorMarkup);
  }
  function restoreNativeSuccessControls(form, state) {
    if (state.controls) {
      // The form stays visible: it re-renders with the posted values, still in insert mode.
      // The files uploaded for the saved record are its notes now, and the next save of an insert form creates another record.
      const controls = state.controls.filter(
        ({ id }) => id !== 'AttachFile_HiddenField_AnnotationIds' && !(state.insert && id.endsWith('_EntityID')),
      );
      restorePostedControls(form, controls);
      if (state.insert) postbackInsertRender(form);
      return;
    }
    const idInput = form.querySelector("input[type=hidden][id$='_EntityID']");
    if (idInput && state.id && !idInput.value) idInput.value = state.id;
  }
  function postNativeSuccess(state) {
    const lookup =
      /^\/_portal\/modal-form-template-path\//i.test(location.pathname) &&
      new URLSearchParams(location.search).get('lookup');
    /* NOSONAR: target origin is dynamic by contract */ w.parent.postMessage(
      lookup ? JSON.stringify({ type: 'Success', name: state.name ?? '', id: state.id || null }) : 'Success',
      '*',
    );
  }
  document.addEventListener('DOMContentLoaded', restoreNativeSuccess);

  w.__portalSimulation = w.__portalSimulation || {};
  w.__portalSimulation.webForms = { submit: submitNativeForm };
})();
