// Ends the process trees of an owner that is gone; run by the shell that waited for that (groupWatchdog).
import { endOrphanedGroups, LEFT_GROUPS_ENV } from './child-groups.mjs';

await endOrphanedGroups(JSON.parse(process.env[LEFT_GROUPS_ENV]));
