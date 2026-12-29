// @test-kind contract: Workflow qualification belongs to the exact release and archive tested by Refract.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FEATURED_TOOLS, qualifiedTool } from '../prism/ui/tools/catalogue.mjs';

test('a different archive cannot inherit a featured release’s workflow or write classification', () => {
  assert.equal(FEATURED_TOOLS.length, 10);
  for (const tool of FEATURED_TOOLS) {
    assert.match(tool.sha256, /^[0-9a-f]{64}$/);
    assert.equal(
      qualifiedTool({ ...tool, packageId: tool.packageId.toLowerCase(), sha256: tool.sha256.toUpperCase() }),
      tool,
    );
    assert.equal(qualifiedTool({ ...tool, version: '0.0.0' }), null);
    for (const sha256 of [undefined, 42, '0'.repeat(64)]) assert.equal(qualifiedTool({ ...tool, sha256 }), null);
  }
  // FetchXML Builder can save views and publish changes.
  assert.equal(FEATURED_TOOLS.find((tool) => tool.id === 'fetchxml-builder').writes, true);
});
