import fs from 'node:fs/promises';

/** A failed read can omit error.path even for a directory. Only direct CLI inputs have an option. */
export async function readInputFile(file, option = null) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    error.path ??= file;
    error.inputOption = option;
    throw error;
  }
}
