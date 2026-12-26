// Finds text that V8 still keeps as a tree of its parts, in a snapshot of the heap of this process.
import v8 from 'node:v8';

/**
 * The joined strings in memory that have a part which holds `marker`: `trees` still have their parts, a wrapper is what
 * remains of a tree when its text was made flat in place.
 */
export async function joinedTexts(marker) {
  const chunks = [];
  for await (const chunk of v8.getHeapSnapshot()) chunks.push(chunk);
  const { snapshot, nodes, edges, strings } = JSON.parse(chunks.join(''));
  const { node_fields, node_types, edge_fields } = snapshot.meta;
  const [type, name, edgeCount] = ['type', 'name', 'edge_count'].map((field) => node_fields.indexOf(field)),
    [edgeName, target] = ['name_or_index', 'to_node'].map((field) => edge_fields.indexOf(field)),
    joined = node_types[type].indexOf('concatenated string');
  const marked = strings.map((text) => text.includes(marker));
  const found = { trees: 0, wrappers: 0 };
  let edge = 0;
  for (let node = 0; node < nodes.length; node += node_fields.length) {
    const end = edge + nodes[node + edgeCount] * edge_fields.length;
    const parts = {};
    if (nodes[node + type] === joined)
      for (let at = edge; at < end; at += edge_fields.length)
        parts[strings[edges[at + edgeName]]] = nodes[edges[at + target] + name];
    edge = end;
    if (!marked[parts.first] && !marked[parts.second]) continue;
    // The second part of a wrapper is the empty text.
    if (strings[parts.second]) found.trees++;
    else found.wrappers++;
  }
  return found;
}
