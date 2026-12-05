// The native preform bundle carries jQuery Migrate 3.4.0 with migrateMute set. Modelled surface: a jqXHR keeps the
// deprecated success, error and complete callbacks registration methods, which jQuery 3 removed; jQuery('#') is an
// empty set (selector-empty-id); an attribute selector with an unquoted '#' value is quoted (selector-hash). Muted
// warnings are still listed once each in jQuery.migrateWarnings, as Migrate does. The client runtime (platform.mjs)
// models the .load(handler) event shorthand.
(function ($) {
  if (!$?.ajax || $.ajax.__ppMigrateJqXHR) return;
  if ($.migrateMute === undefined) $.migrateMute = true;
  if (!Array.isArray($.migrateWarnings)) $.migrateWarnings = [];
  const warned = new Set();
  const warn = (code, message) => {
    const text = `${message} [${code}]`;
    if (warned.has(text)) return;
    warned.add(text);
    $.migrateWarnings.push(text);
    if (!$.migrateMute) console.warn('JQMIGRATE: ' + text);
  };
  const ajax = $.ajax;
  const wrapped = function () {
    const jqXHR = ajax.apply(this, arguments);
    if (jqXHR && typeof jqXHR.promise === 'function') {
      if (typeof jqXHR.success !== 'function') jqXHR.success = jqXHR.done;
      if (typeof jqXHR.error !== 'function') jqXHR.error = jqXHR.fail;
      if (typeof jqXHR.complete !== 'function') jqXHR.complete = jqXHR.always;
    }
    return jqXHR;
  };
  Object.assign(wrapped, ajax);
  wrapped.__ppMigrateJqXHR = true;
  $.ajax = wrapped;

  const init = $.fn.init;
  $.fn.init = function (selector) {
    const args = Array.prototype.slice.call(arguments);
    if (selector === '#') {
      warn('selector-empty-id', "jQuery( '#' ) is not a valid selector");
      args[0] = [];
    }
    return init.apply(this, args);
  };
  $.fn.init.prototype = $.fn;

  const attributeHash = /\[(\s*[-\w]+\s*)([~|^$*]?=)\s*([-\w#]*?#[-\w#]*)\s*\]/;
  const attributeHashes = new RegExp(attributeHash.source, 'g');
  const find = $.find;
  const quotedFind = function (selector) {
    const args = Array.prototype.slice.call(arguments);
    if (typeof selector === 'string' && attributeHash.test(selector)) {
      try {
        document.querySelector(selector);
      } catch {
        const quoted = selector.replace(attributeHashes, (_, attr, op, value) => `[${attr}${op}"${value}"]`);
        try {
          document.querySelector(quoted);
          warn('selector-hash', "Attribute selector with '#' must be quoted: " + args[0]);
          args[0] = quoted;
        } catch {
          warn('selector-hash', "Attribute selector with '#' was not fixed: " + args[0]);
        }
      }
    }
    return find.apply(this, args);
  };
  Object.assign(quotedFind, find);
  $.find = quotedFind;
})(globalThis.jQuery);
