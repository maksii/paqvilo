// The queues, topics and subscriptions that providers.messaging declares, as the local message bus and the Service Bus
// endpoint read them. A subscription is the entity `<topic>/subscriptions/<name>`; a message sent to its topic is copied
// into each subscription with a matching filter.

const EMPTY = Object.freeze({ queues: {}, topics: {} });

/** Merges the declarations of every local-queue provider: their buses share one message table. */
export function messagingTopology(settings = {}) {
  const policies = new Map(),
    topics = new Map();
  for (const provider of Object.values(settings ?? {})) {
    if (provider?.kind !== 'local-queue') continue;
    const { queues, topics: declared } = { ...EMPTY, ...provider };
    for (const [name, queue] of Object.entries(queues)) policies.set(name, queue);
    for (const [name, topic] of Object.entries(declared)) {
      const subscriptions = Object.entries(topic.subscriptions).map(([id, subscription]) => ({
        entity: `${name}/subscriptions/${id}`,
        filters: subscription.filters ?? null,
      }));
      topics.set(name, { duplicateDetection: topic.duplicateDetection === true, subscriptions });
      for (const [id, subscription] of Object.entries(topic.subscriptions))
        policies.set(`${name}/subscriptions/${id}`, { ...subscription, topic: name });
    }
  }
  const declared = [...policies.keys(), ...topics.keys()];
  const spelling = new Map(declared.map((name) => [name.toLowerCase(), name]));
  return {
    topics,
    /** The declared spelling of a name, which Service Bus compares without case; an undeclared name as it is. */
    nameOf: (entity) => spelling.get(entity.toLowerCase()) ?? entity,
    /** { maxDeliveryCount, lockDurationMs?, deadLetterOnExpiration?, duplicateDetection?, topic? } of a declared queue or subscription, else null. */
    policyOf: (entity) => policies.get(entity) ?? null,
    /** Declared queue, topic and subscription names. */
    names: () => declared,
  };
}

const matches = ({ properties = {}, ...fields }, message) =>
  Object.entries(fields).every(([name, value]) => message[name] === value) &&
  Object.entries(properties).every(([name, value]) => message.properties?.[name] === value);

/** The subscriptions of a declared topic that take a message: every one without filters, else those with one that matches. */
export const matchingSubscriptions = (topic, message) =>
  topic.subscriptions.filter(({ filters }) => !filters || filters.some((filter) => matches(filter, message)));
