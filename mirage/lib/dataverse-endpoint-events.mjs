// Local captures for serviceendpoint contracts 7 and 9. The event type, source and subject are Mirage conventions.
// See docs/messaging-and-outbox.md for the published schemas and the limits of this model.
const HUB = /^event-hub\/[A-Za-z0-9][A-Za-z0-9._~-]{0,259}$/;
const GRID = /^event-grid\/[A-Za-z0-9][A-Za-z0-9._~-]{0,259}$/;

export function acceptsLocalEvent(endpoint, target) {
  if (target?.providerId !== 'local' || target.bus.descriptor?.name !== 'message-bus:local' || target.bus.syncIo)
    return false;
  if (Number(endpoint.contract) === 7) return HUB.test(target.entity) && Number(endpoint.messageformat) === 2;
  return (
    Number(endpoint.contract) === 9 &&
    GRID.test(target.entity) &&
    (endpoint.messageformat == null || Number(endpoint.messageformat) === 2) &&
    [1, 2].includes(Number(endpoint.schematype))
  );
}

function gridPayload(context, schema, id) {
  // Reuse the pipeline's serialized timestamp, including for a replayed asynchronous job.
  const epoch = /^\/Date\((-?\d+)(?:\+0000)?\)\/$/.exec(context.OperationCreatedOn)[1];
  const time = new Date(Number(epoch)).toISOString();
  const type = `Dataverse.${context.MessageName}`;
  const source = context.OrganizationId ? `/dataverse/${encodeURIComponent(context.OrganizationId)}` : '/dataverse';
  const subject = ['/tables', context.PrimaryEntityName, context.PrimaryEntityId]
    .filter(Boolean)
    .map((part, index) => (index ? encodeURIComponent(part) : part))
    .join('/');
  if (schema === 2)
    return {
      body: { specversion: '1.0', type, source, id, time, subject, datacontenttype: 'application/json', data: context },
      contentType: 'application/cloudevents+json',
    };
  return {
    body: [{ id, eventType: type, subject, eventTime: time, dataVersion: '1.0', data: context }],
    contentType: 'application/json',
  };
}

export function serviceEndpointPayload(endpoint, context) {
  const contract = Number(endpoint.contract);
  if (contract !== 7 && contract !== 9)
    return {
      transport: 'servicebus',
      channel: contract === 5 ? 'topic' : 'queue',
      body: context,
      messageId: context.OperationId,
    };
  // The local bus deduplicates by entity and message ID. Preserve retries of the same step while keeping
  // independent registrations on the same operation distinct.
  const step = context.OwningExtension.Id;
  const messageId = step && `${context.OperationId}:${step}`;
  if (contract === 9)
    return {
      transport: 'eventgrid',
      channel: 'topic',
      messageId,
      ...gridPayload(context, Number(endpoint.schematype), messageId),
    };
  return { transport: 'eventhub', channel: 'hub', messageId, body: context, contentType: 'application/json' };
}
