import fs from 'node:fs/promises';
import { jsonErrorPosition, withoutContent } from '../../mirage/lib/path-options.mjs';
import { savedText } from '../local-file.mjs';

/**
 * The text of an input file, without the byte order mark Windows PowerShell 5.1 and some editors write. A failed read can
 * omit error.path even for a directory. Only direct CLI inputs have an option.
 */
export async function readInputFile(file, option = null) {
  try {
    return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  } catch (error) {
    error.path ??= file;
    error.inputOption = option;
    throw error;
  }
}

/**
 * The JSON object of an input file. A refusal names the option, the file and the position, never the content: it may be
 * a credential.
 */
export async function readInputJson(file, option) {
  const text = savedText(await readInputFile(file, option), file);
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const where = jsonErrorPosition(text, error);
    withoutContent(error, where);
    throw new Error(`--${option} ${file} is not valid JSON (${where}). Fix the file.`, { cause: error });
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`--${option} ${file} does not hold a JSON object. Fix the file.`);
  return value;
}
