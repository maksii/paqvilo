import { app } from '@azure/functions';
import { createContactAction } from './contact-action.mjs';

app.http('contactAction', {
  route: 'contact-action',
  methods: ['POST', 'OPTIONS'],
  authLevel: 'anonymous',
  handler: createContactAction(),
});
