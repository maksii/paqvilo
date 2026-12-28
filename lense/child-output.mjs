// The end of a child process's output, for ES modules (child-output.cjs).
import childOutput from './child-output.cjs';

export const { releaseOutputAtExit, runSync } = childOutput;
