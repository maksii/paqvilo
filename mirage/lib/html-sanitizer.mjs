// sanitize-html brings its HTML parser and postcss: about 80 modules, used only where authored or stored HTML is cleaned.
// A runtime that renders none never loads them.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let sanitize;

/** The sanitize-html function (with its `defaults` and `simpleTransform`), loaded with the first HTML to clean. */
export const htmlSanitizer = () => (sanitize ??= require('sanitize-html'));
