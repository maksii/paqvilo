// The YAML library for test files, imported statically. A checkout installs the library for the toolkit and again for
// mirage/. A test that imports it from here, also one under mirage/, gets the toolkit's copy, which is the one that
// lense/yaml-lazy.mjs loads for the runtime: the test process evaluates one copy (72 modules) instead of two.
export * from 'yaml';
export { default } from 'yaml';
