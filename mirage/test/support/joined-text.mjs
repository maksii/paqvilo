// Finds text that V8 still keeps as a tree of its parts, in a snapshot of the heap of this process.
import v8 from 'node:v8';

/** How many joined strings are in memory that have a part which holds `marker`. */
export async function joinedTexts(marker) {
  const chunks = [];
  for await (const chunk of v8.getHeapSnapshot()) chunks.push(chunk);
  const { snapshot, nodes, edges, strings } = JSON.parse(chunks.join(''));
  const { node_fields, node_types, edge_fields } = snapshot.meta;
  const field = (name) => node_fields.indexOf(name);
  const [type, name, edgeCount] = ['type', 'name', 'edge_count'].map(field),
    joined = node_types[type].indexOf('concatenated string'),
    target = edge_fields.indexOf('to_node');
  const marked = strings.map((text) => text.includes(marker));
  let found = 0,
    edge = 0;
  for (let node = 0; node < nodes.length; node += node_fields.length) {
    const end = edge + nodes[node + edgeCount] * edge_fields.length;
    let holds = false;
    for (; edge < end; edge += edge_fields.length) holds ||= marked[nodes[edges[edge + target] + name]];
    if (holds && nodes[node + type] === joined) found++;
  }
  return found;
}
