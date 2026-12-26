import { app } from '@azure/functions';
import { registerPortalFunctions } from './contact-action.mjs';

registerPortalFunctions(app);
