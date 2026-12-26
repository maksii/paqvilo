/** The option that turns on the Node.js permission model; the first releases of Node.js 22 know only the older name. */
export const permissionOption = process.allowedNodeEnvironmentFlags.has('--permission')
  ? '--permission'
  : '--experimental-permission';
