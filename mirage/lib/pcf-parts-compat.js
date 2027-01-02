/* Local equivalents of the language helpers that the platform's control bundle puts on every page. The bundle's control
 * runtime, React and the platform libraries are not part of the toolkit. */
// The platform adds the helper by assignment, so a for…in loop over a list meets it there too.
Array.prototype.first ??= /* NOSONAR: page scripts use this global helper */ function (matches) {
  return (matches ? this.find((item) => matches(item)) : this[0]) ?? null;
};
