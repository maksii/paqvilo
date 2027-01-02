/** Browser-safe evidence policy. Embed this factory, not a second copy of its rules. */
export function inspectionEvidenceRuntime() {
  const text = (value, limit = 512) =>
    typeof value === 'string' && value.length > 0 && value.length <= limit && !value.includes('\0') ? value : null;
  const unique = (rows, key) => [...new Map(rows.map((row) => [key(row), row])).values()];
  const regionOf = (value) => {
    if (!value || !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)) return undefined;
    if (value.start < 0 || value.end < value.start || value.end > 1_000_000_000) return undefined;
    return {
      start: value.start,
      end: value.end,
      ...(Number.isSafeInteger(value.line) && value.line > 0 ? { line: value.line } : {}),
      ...(Number.isSafeInteger(value.column) && value.column > 0 ? { column: value.column } : {}),
    };
  };
  function normalizeInspectionScope(value) {
    if (
      !value ||
      !text(value.documentId, 256) ||
      !text(value.frameId, 256) ||
      !Number.isSafeInteger(value.uiEpoch) ||
      value.uiEpoch < 0 ||
      !text(value.sourceRevision, 256)
    )
      return null;
    return {
      documentId: value.documentId,
      frameId: value.frameId,
      uiEpoch: value.uiEpoch,
      sourceRevision: value.sourceRevision,
    };
  }
  function compareInspectionScopes(packet, current) {
    const a = normalizeInspectionScope(packet),
      b = normalizeInspectionScope(current);
    const observation =
      a && b && a.documentId === b.documentId && a.frameId === b.frameId && a.uiEpoch === b.uiEpoch
        ? 'current'
        : 'stale';
    return {
      owner: observation,
      source: observation === 'current' && a.sourceRevision === b.sourceRevision ? 'current' : 'stale',
    };
  }
  function normalizeInspectionSourceRef(value) {
    if (!value || typeof value !== 'object' || !text(value.id ?? value.key ?? value.sourceKey, 8192)) return null;
    const result = { id: value.id ?? value.key ?? value.sourceKey };
    copyInspectionSourceText(value, result);
    copyInspectionSourceMetadata(value, result);
    return result;
  }
  function copyInspectionSourceText(value, result) {
    for (const key of [
      'key',
      'sourceKey',
      'componentKey',
      'placementKey',
      'kind',
      'recordId',
      'name',
      'label',
      'ref',
      'sourceRevision',
      'contentRevision',
      'currentContentRevision',
      'relationship',
      'languageId',
      'profileId',
      'layer',
      'evidenceLabel',
    ]) {
      const clean = text(value[key], ['key', 'sourceKey', 'ref'].includes(key) ? 16384 : 1024);
      if (clean) result[key] = clean;
    }
  }
  function copyInspectionSourceMetadata(value, result) {
    if (value.lcid !== undefined && Number.isSafeInteger(value.lcid) && value.lcid >= 0) result.lcid = value.lcid;
    if (['available', 'pending', 'unavailable'].includes(value.currentState)) result.currentState = value.currentState;
    if (
      Array.isArray(value.fieldPath) &&
      value.fieldPath.length <= 32 &&
      value.fieldPath.every((part) => text(part, 512))
    )
      result.fieldPath = [...value.fieldPath];
    const region = regionOf(value.region);
    if (region) result.region = region;
    if (text(value.correction?.id, 128)) result.correction = { id: value.correction.id };
    if (value.observations && typeof value.observations === 'object') {
      result.observations = {};
      for (const key of ['declared', 'requested', 'served', 'parsed', 'executed', 'mounted'])
        if ([true, false, 'unavailable'].includes(value.observations[key]))
          result.observations[key] = value.observations[key];
    }
  }
  const componentOf = (value) => {
    if (!value || typeof value !== 'object' || !text(value.kind, 128)) return null;
    const result = { kind: value.kind };
    for (const key of [
      'key',
      'id',
      'recordId',
      'name',
      'label',
      'entity',
      'field',
      'controlName',
      'formId',
      'viewId',
      'namespace',
      'constructorName',
      'mountState',
    ]) {
      const clean = text(value[key], key === 'key' ? 8192 : 1024);
      if (clean) result[key] = clean;
    }
    if (Number.isSafeInteger(value.formFactor) && value.formFactor >= 0 && value.formFactor <= 2)
      result.formFactor = value.formFactor;
    if (
      !result.key &&
      !result.id &&
      !result.recordId &&
      !result.controlName &&
      !result.field &&
      !result.name &&
      !(result.kind === 'table' && result.entity)
    )
      return null;
    result.key ??= [
      result.kind,
      result.entity,
      result.id ?? result.recordId ?? result.controlName ?? result.field ?? result.name,
    ]
      .filter(Boolean)
      .join(':');
    return result.key === result.kind ? null : result;
  };
  // A column is one component whether a producer calls it a field (Mirage's render registry) or a column (the node
  // observation): the same column key is the same column, never two owners.
  // The same goes for the view a list shows: 'list-view' in the render registry, 'view' in the node observation.
  // And a subgrid named by the view it shows (the render registry keys it view:<id>) is that view.
  const kindAliases = { field: 'column', 'list-view': 'view' };
  const aliasOf = (value) =>
    kindAliases[value?.kind] ??
    (value?.kind === 'subgrid' && String(value.key ?? '').startsWith('view:') ? 'view' : undefined);
  const componentKey = (value) => (value ? (aliasOf(value) ?? value.kind) + '\0' + value.key : '');
  const refKey = (value) =>
    JSON.stringify([
      value.sourceKey ?? value.key ?? value.id,
      value.region ?? null,
      value.relationship ?? null,
      value.sourceRevision ?? null,
      value.contentRevision ?? null,
    ]);
  const localProofs = new Set([
    'render-literal',
    'render-platform',
    'render-generated',
    'mirage-registry',
    'mirage-owner',
  ]);
  const ownerProofs = new Set([
    ...localProofs,
    'runtime-owner',
    'native-api',
    'native-api-owner',
    'native-component-id',
    'native-field-id',
    // A generic platform wrapper joined to the component its web page record names (adx_entityform and the like).
    'page-configured-component',
    'model-driven-binding',
    'lense-applied-literal',
    'served-platform',
    // The proof of an element that contains the selected one (a "Contained in" row).
    'served-literal',
    'served-generated',
    'render-generated',
    // The element loads this file: its address resolves to it.
    'resource-url',
    // The document is the response a web template writes (not a page of markup); a tag the document does not write.
    'page-output',
    'implied-element',
    // The script that created the element was seen doing it: named beside the element as what made it.
    'observed-dom-callsite',
    // The browser reported that the element was moved or changed (its row says why no script is named).
    'observed-dom-change',
  ]);
  // Proofs that name the file and place an element came from. "served-": read off the document a live portal served,
  // where the element stands exactly where the source puts it; "-generated": the element was written by the Liquid
  // code at that place, not by literal markup.
  const sourceProofs = new Set([
    'render-literal',
    'render-platform',
    'render-generated',
    'lense-applied-literal',
    'served-literal',
    'served-generated',
    'observed-dom-callsite',
  ]);
  // How a proof or reason established a match, in the words of the page. A code without a label shows nothing.
  const proofLabels = {
    'render-literal': 'Rendered from this file',
    // Mirage names the component it rendered, not a file: a known file is a source row of its own.
    'mirage-registry': 'Identified by Mirage',
    'mirage-owner': 'Rendered from this file',
    'lense-applied-literal': 'Rendered from your local file',
    'render-platform': 'Rendered by the portal for this component',
    'render-derived': 'Generated from this file',
    'render-generated': 'Generated by this Liquid code',
    'served-literal': 'Found at this place in the served page',
    'served-generated': 'Generated by this Liquid code',
    'served-drift': 'Not in your local copy of this file: the deployed version differs here',
    'served-platform': 'Added by the portal around your templates',
    'resource-url': 'Loaded by this element',
    'page-output': 'The browser shows the response this template writes',
    'implied-element': 'The page does not write this tag: the browser adds it',
    'render-invocation': 'Included by this template',
    'render-record': 'Shows this record',
    'export-definition': 'Defined in this file',
    'native-dom': 'Matched by field name on the page',
    'declared-include': 'Referenced by this page',
    'native-api': 'Reported by the app',
    'native-api-owner': 'Reported by the app',
    'native-component-id': 'Matched by component ID on the page',
    'native-field-id': 'Matched by field ID on the page',
    'page-configured-component': 'Configured on this web page',
    'rendered-declaration': 'Named by the page, not by your sources',
    'view-definition-missing': 'Named by the page; the view is not in your Solution sources',
    'form-layout-unavailable': 'Named by the page; the form layout was not read',
    'model-driven-binding': 'Bound on the open form',
    'requested-input': 'From the page address',
    'observed-dom-callsite': 'Created by this script',
    'observed-dom-change': 'Changed on this page',
    'column-definition-unavailable': 'Column not found in your sources',
    'opening-input-is-not-current-identity': 'From the page address, not from the open form',
    'no-current-exported-command-identifier-match': 'No command in your sources matches',
  };
  // Notices the person can act on. "No proof" notices repeat what the Not found badge already says.
  const noticeLabels = {
    'contradictory-current-owner-evidence': 'Several components match this element.',
    'contradictory-current-source-evidence': 'Several source files match this element.',
    'unsupported-evidence-version': 'Select the element again.',
    'invalid-selection-scope': 'Select the element again.',
  };

  function buildInspectionRefIndex(refs) {
    const byId = new Map(),
      ambiguousRefs = new Set();
    const identityKey = (ref) =>
      JSON.stringify([
        ref.sourceKey ?? ref.key ?? ref.id,
        ref.componentKey,
        ref.recordId,
        ref.fieldPath,
        ref.languageId,
        ref.lcid,
        ref.profileId,
        ref.layer,
        ref.kind,
        ref.ref,
      ]);
    for (const ref of refs) {
      const previous = byId.get(ref.id) ?? [];
      if (previous.some((item) => identityKey(item) !== identityKey(ref))) ambiguousRefs.add(ref.id);
      byId.set(ref.id, [...previous, ref]);
    }
    return { byId, ambiguousRefs };
  }

  function normalizeInspectionFacts(input, scope, rawFacts) {
    return rawFacts.slice(0, 256).flatMap((value, index) => {
      const fact = normalizeInspectionFact(value, index, input, scope);
      return fact ? [fact] : [];
    });
  }

  function normalizeInspectionFact(value, index, input, scope) {
    if (!value || typeof value !== 'object' || !text(value.proof ?? value.kind, 128)) return null;
    let dimension;
    if (value.dimension === 'direct') dimension = 'source';
    else if (value.dimension === 'component') dimension = 'owner';
    else dimension = value.dimension;
    if (!['owner', 'source', 'enclosing', 'context'].includes(dimension)) return null;
    const factScope = normalizeInspectionScope(value.scope);
    const freshness = compareInspectionScopes(factScope, scope);
    const sourceRevision = text(value.renderSourceRevision ?? value.sourceRevision, 256) ?? factScope?.sourceRevision;
    // The sources moved on since this fact was made. For a portal page the files saved since the page loaded are
    // known: only a fact about one of them is outdated (decided per file below). Without that knowledge every fact
    // made before the change is.
    const moved = sourceRevision !== scope.sourceRevision;
    if (moved && !scope.changedFiles) freshness.source = 'stale';
    if (input.node?.connected === false || value.stale === true) freshness.owner = freshness.source = 'stale';
    const proof = value.proof ?? value.kind;
    const allowed = !localProofs.has(proof) || input.mode === 'local';
    const liquid = liquidOf(value.liquid);
    return {
      id: text(value.id, 256) ?? 'fact-' + index,
      dimension,
      proof,
      freshness,
      subject: text(value.subject, 8192) ?? text(input.node?.id, 256) ?? 'selection',
      predicate: text(value.predicate, 128) ?? (dimension === 'source' ? 'definition' : 'identity'),
      binding: componentOf(value.binding ?? value.component),
      sourceRefIds: Array.isArray(value.sourceRefIds)
        ? value.sourceRefIds.slice(0, 32).filter((id) => text(id, 8192))
        : [],
      sourceRefBindings: (Array.isArray(value.sourceRefBindings) ? value.sourceRefBindings : [])
        .slice(0, 32)
        .filter((ref) => text(ref?.id, 8192) && text(ref.sourceRevision, 256) && text(ref.contentRevision, 1024))
        .map((ref) => ({ id: ref.id, sourceRevision: ref.sourceRevision, contentRevision: ref.contentRevision })),
      sourceRevision,
      region: regionOf(value.region),
      reason: text(value.reason, 256),
      label: text(value.label, 512) ?? (generatedProofs.has(proof) ? liquidLabel(liquid) : null),
      ...(liquid.length ? { liquid } : {}),
      moved,
      allowed,
      conflict: proof === 'lifecycle-conflict' || proof === 'binding-conflict',
    };
  }

  // The Liquid code that wrote generated markup, as the producer read it: at most four tags or outputs, by name.
  const generatedProofs = new Set(['served-generated', 'render-generated']);
  const LIQUID_FLOW_TAGS = new Set([
    'if',
    'elsif',
    // Not in the documented Liquid tags (Learn lists only `elsif`), but observed: a live portal renders a site's
    // Breadcrumbs web template, which branches with `{% elseif %}`, and serves each branch's markup.
    'elseif',
    'else',
    'endif',
    'unless',
    'endunless',
    'case',
    'when',
    'endcase',
    'for',
    'endfor',
    'assign',
    'capture',
    'endcapture',
  ]);
  function liquidOf(value) {
    if (!Array.isArray(value)) return [];
    return value
      .slice(0, 4)
      .filter((token) => ['tag', 'output'].includes(token?.kind) && text(token.name, 64))
      .map((token) => ({ kind: token.kind, name: token.name }));
  }
  // A component tag (entityform, entitylist, include and the like) names what wrote the markup; control flow does not.
  function liquidLabel(liquid) {
    const names = [
      ...new Set(
        liquid.filter((token) => token.kind === 'tag' && !LIQUID_FLOW_TAGS.has(token.name)).map((token) => token.name),
      ),
    ];
    return names.length === 1 && /^[a-z][a-z0-9_]*$/i.test(names[0]) ? `Generated by the ${names[0]} tag` : null;
  }

  function ownerEvidenceConflicts(exactOwners, ownerConflicts) {
    const groups = new Map();
    for (const fact of exactOwners) {
      const key = fact.subject + '\0' + fact.predicate;
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(componentKey(fact.binding));
    }
    return (
      ownerConflicts.length > 0 ||
      new Set(exactOwners.map((fact) => componentKey(fact.binding))).size > 1 ||
      [...groups.values()].some((group) => group.size > 1)
    );
  }

  /* NOSONAR */ function applyOwnerStatus(ownerRows, exactOwners, conflicted, input, result, evidenceOf, notice) {
    if (conflicted) {
      result.owner.status = 'conflicting';
      result.conflicts.push(notice('owner', 'contradictory-current-owner-evidence'));
    } else if (exactOwners.length) {
      // One component named by several producers under alias kinds (a Mirage field, an observed column) is named by
      // its canonical kind, with what each producer adds about it.
      const canonical = (fact) => !aliasOf(fact.binding);
      const selected = exactOwners.find(canonical) ?? exactOwners[0];
      const component =
        exactOwners.length > 1
          ? Object.assign(
              {},
              ...exactOwners.filter((fact) => fact !== selected).map((f) => f.binding),
              selected.binding,
            )
          : selected.binding;
      result.owner = { status: 'exact', component, evidence: exactOwners.map(evidenceOf) };
    } else if (ownerRows.some((fact) => fact.freshness.owner === 'current')) result.owner.status = 'candidate';
    else if (ownerRows.length || input.node?.connected === false) result.owner.status = 'stale';
  }

  function addOwnerCandidates(ownerRows, result) {
    for (const fact of ownerRows)
      if (result.owner.status !== 'exact' || componentKey(fact.binding) !== componentKey(result.owner.component))
        result.candidates.push({
          status: fact.freshness.owner === 'stale' ? 'stale' : 'candidate',
          component: fact.binding,
          reason: fact.reason ?? fact.proof,
          label: fact.label ?? proofLabels[fact.reason] ?? proofLabels[fact.proof],
        });
  }

  /* NOSONAR */ function inspectionSourceStatus(ref, id, ambiguousRefs, versionConflict, stale, exactProof, verified) {
    if (['pending', 'unavailable'].includes(ref.currentState)) return 'unavailable';
    if (ambiguousRefs.has(id) || versionConflict) return 'conflicting';
    if (stale) return 'stale';
    if (exactProof && verified) return 'exact';
    return 'candidate';
  }

  function inspectionSourceChoices(fact, id, versions) {
    const binding = fact.sourceRefBindings.find((ref) => ref.id === id);
    const relevant = versions.filter((ref) =>
      binding
        ? ref.sourceRevision === binding.sourceRevision && ref.contentRevision === binding.contentRevision
        : !fact.sourceRevision || ref.sourceRevision === fact.sourceRevision,
    );
    let choices;
    if (relevant.length) choices = relevant;
    else if (binding) choices = [];
    else choices = versions;
    return {
      binding,
      choices,
      versionConflict:
        new Set(choices.map((ref) => JSON.stringify([ref.sourceRevision, ref.contentRevision]))).size > 1,
    };
  }

  const filePath = (value) =>
    String(value ?? '')
      .replaceAll('\\', '/')
      .toLowerCase();
  /* NOSONAR */ function inspectionRefIsStale(fact, ref, currentById, scope) {
    if (
      fact.freshness.source === 'stale' ||
      (ref.currentContentRevision && ref.currentContentRevision !== ref.contentRevision) ||
      (currentById.has(ref.id) && currentById.get(ref.id).contentRevision !== ref.contentRevision)
    )
      return true;
    if (!fact.moved && !(ref.sourceRevision && ref.sourceRevision !== scope.sourceRevision)) return false;
    // Another file was saved since: this file is as it was when the page loaded, so what the page shows of it is
    // still what the file says. Unknown which files changed: outdated.
    return !scope.changedFiles || !ref.ref || scope.changedFiles.has(filePath(ref.ref));
  }

  function resolveInspectionSourceRow(fact, id, byId, currentById, ambiguousRefs, scope, owner) {
    const versions = byId.get(id) ?? [];
    const { choices, versionConflict } = inspectionSourceChoices(fact, id, versions);
    const ref = choices[0];
    if (!ref) return { fact, ref: null, status: 'unavailable' };
    const stale = inspectionRefIsStale(fact, ref, currentById, scope);
    const matchesOwner =
      owner.status === 'exact' &&
      (componentKey(fact.binding) === componentKey(owner.component) || ref.componentKey === owner.component.key);
    const exactProof =
      fact.allowed && (sourceProofs.has(fact.proof) || (fact.proof === 'export-definition' && matchesOwner));
    const verified = Boolean(ref.ref && (ref.sourceKey ?? ref.key) && ref.sourceRevision && ref.contentRevision);
    return {
      fact,
      ref: {
        ...ref,
        evidenceLabel: ref.evidenceLabel ?? fact.label ?? proofLabels[fact.proof],
        ...(fact.region ? { region: fact.region } : {}),
        // The portal rendered this page from another version of the file than the comparison baseline holds.
        ...(ref.ref && scope.servedDiffers?.has(filePath(ref.ref)) ? { servedVersion: 'differs' } : {}),
      },
      status: inspectionSourceStatus(ref, id, ambiguousRefs, versionConflict, stale, exactProof, verified),
    };
  }

  function buildInspectionSourceRows(sourceFacts, byId, currentById, ambiguousRefs, scope, owner) {
    return sourceFacts.flatMap((fact) =>
      fact.sourceRefIds.map((id) =>
        resolveInspectionSourceRow(fact, id, byId, currentById, ambiguousRefs, scope, owner),
      ),
    );
  }

  function inspectionSourceConflict(sourceRows, exactSources, facts, refKey) {
    const sourceGroups = new Map();
    for (const { fact, ref } of exactSources) {
      // Definitions of different components (a column and the form that places it) are not competing definitions.
      const group = fact.subject + '\0' + (ref.relationship ?? fact.predicate) + '\0' + (ref.componentKey ?? '');
      if (!sourceGroups.has(group)) sourceGroups.set(group, new Set());
      sourceGroups.get(group).add(refKey(ref));
    }
    return (
      sourceRows.some((row) => row.status === 'conflicting') ||
      facts.some((fact) => fact.dimension === 'source' && fact.conflict && fact.freshness.source === 'current') ||
      [...sourceGroups.values()].some((group) => group.size > 1)
    );
  }

  /* NOSONAR */ function applyInspectionSourceStatus(sourceRows, exactSources, sourceConflict, result, notice) {
    if (sourceConflict) {
      result.source.status = 'conflicting';
      result.conflicts.push(notice('source', 'contradictory-current-source-evidence'));
    } else if (exactSources.length) result.source.status = 'exact';
    else if (sourceRows.some((row) => row.status === 'stale')) result.source.status = 'stale';
    else if (sourceRows.some((row) => row.status === 'candidate')) result.source.status = 'candidate';
  }

  function inspectionSourceRefs(sourceRows, sourceConflict, refKey, unique) {
    const refPriority = { unavailable: 0, stale: 1, candidate: 2, exact: 3, conflicting: 4 };
    const refs = unique(
      sourceRows
        .filter((row) => row.ref)
        .map(({ ref, status }) => ({
          ...ref,
          status: sourceConflict && status === 'exact' ? 'conflicting' : status,
        }))
        .sort((a, b) => refPriority[a.status] - refPriority[b.status]),
      refKey,
    );
    const exactRefIdentities = new Set(
      refs
        .filter((ref) => ref.status === 'exact')
        .map((ref) =>
          JSON.stringify([
            ref.sourceKey ?? ref.key ?? ref.id,
            ref.sourceRevision,
            ref.contentRevision,
            ref.relationship ?? null,
          ]),
        ),
    );
    return refs.filter(
      (ref) =>
        ref.status !== 'candidate' ||
        !exactRefIdentities.has(
          JSON.stringify([
            ref.sourceKey ?? ref.key ?? ref.id,
            ref.sourceRevision,
            ref.contentRevision,
            ref.relationship ?? null,
          ]),
        ),
    );
  }

  // The definition files of an enclosing component, so it offers the same open/copy actions as a source row.
  // A verified definition of an exactly identified component is exact; every other state is kept as resolved.
  function componentSourceRefs(fact, status, lookup) {
    const refs = fact.sourceRefIds.flatMap((id) => {
      const row = resolveInspectionSourceRow(fact, id, ...lookup, { status: 'unavailable' });
      if (!row.ref) return [];
      const verified = Boolean(
        row.ref.ref && (row.ref.sourceKey ?? row.ref.key) && row.ref.sourceRevision && row.ref.contentRevision,
      );
      // A component's file carries no evidence label of its own: its row already says how it was found.
      const ref = { ...row.ref };
      delete ref.evidenceLabel;
      return [{ ...ref, status: row.status === 'candidate' && status === 'exact' && verified ? 'exact' : row.status }];
    });
    return unique(refs, refKey);
  }

  function appendRelatedInspectionFacts(facts, result, evidenceOf, lookup) {
    for (const fact of facts.filter((row) => ['enclosing', 'context'].includes(row.dimension))) {
      let status;
      if (fact.freshness.owner === 'stale') status = 'stale';
      else if (fact.allowed && ownerProofs.has(fact.proof)) status = 'exact';
      else status = 'candidate';
      if (fact.dimension === 'enclosing')
        result.enclosing.push({
          status,
          component: fact.binding,
          relationship: fact.predicate,
          evidence: [evidenceOf(fact)],
          refs: componentSourceRefs(fact, status, lookup),
        });
      // A context without a component (the template that included the element) is named by its file and place.
      else
        result.facts.push({
          ...evidenceOf(fact),
          status,
          relationship: fact.predicate,
          component: fact.binding,
          ...(fact.binding ? {} : { refs: componentSourceRefs(fact, status, lookup) }),
          ...(fact.region ? { region: fact.region } : {}),
        });
    }
  }

  /* NOSONAR: captures variables of the enclosing function */ function sortInspectionEnclosing(result) {
    const hierarchyOrder = {
      form: 0,
      formxml: 0,
      view: 0,
      table: 1,
      'basic-form': 2,
      'advanced-form-step': 2,
      'advanced-form': 3,
      list: 3,
      markup: 3,
      'platform-shell': 4,
      webpage: 4,
      page: 4,
    };
    result.enclosing.sort(
      (a, b) =>
        (hierarchyOrder[a.component?.kind?.toLowerCase()] ?? 10) -
        (hierarchyOrder[b.component?.kind?.toLowerCase()] ?? 10),
    );
  }

  function applyInspectionLimits(input, rawRefs, rawFacts, result) {
    const omitted = input.completeness?.omitted;
    result.limits.truncated = Boolean(
      input.limits?.truncated ||
      input.completeness?.complete === false ||
      rawRefs.length > 128 ||
      rawFacts.length > 256 ||
      (omitted && Object.values(omitted).some((count) => Number.isFinite(count) && count > 0)),
    );
    const reasons = [
      ...(Array.isArray(input.completeness?.reasons) ? input.completeness.reasons : []),
      ...(Array.isArray(input.limits?.reasons) ? input.limits.reasons : []),
    ];
    result.limits.reasons = unique(
      reasons.slice(0, 32).filter((reason) => text(reason, 256)),
      (reason) => reason,
    );
    result.limits.sources = (Array.isArray(input.limits?.sources) ? input.limits.sources : [])
      .slice(0, 64)
      .filter((item) => text(item?.ref, 16384))
      .map((item) => ({ ref: item.ref, reason: text(item.reason, 256) ?? 'index-omission' }));
    result.limits.omitted = Object.fromEntries(
      Object.entries(input.limits?.omitted ?? {})
        .slice(0, 16)
        .filter(([key, count]) => text(key, 128) && Number.isSafeInteger(count) && count >= 0),
    );
    if (result.limits.truncated && !result.limits.reasons.length) result.limits.reasons.push('bounded-evidence-search');
  }

  /* NOSONAR */ function appendInspectionUnavailable(result, notice) {
    if (result.owner.status === 'unavailable')
      result.unavailable.push(notice('owner', 'no-current-direct-owner-proof'));
    if (result.source.status === 'unavailable')
      result.unavailable.push(notice('source', 'no-current-editable-source-proof'));
  }

  function classifyInspectionFacts(facts) {
    const ownerRows = facts.filter((fact) => fact.dimension === 'owner' && fact.binding);
    const exactOwners = ownerRows.filter(
      (fact) => fact.allowed && fact.freshness.owner === 'current' && ownerProofs.has(fact.proof),
    );
    const ownerConflicts = facts.filter(
      (fact) => fact.dimension === 'owner' && fact.conflict && fact.freshness.owner === 'current',
    );
    const sourceFacts = facts.filter((fact) => fact.dimension === 'source');
    for (const fact of ownerRows)
      if (fact.sourceRefIds.length)
        sourceFacts.push({ ...fact, dimension: 'source', proof: 'export-definition', predicate: 'definition' });
    return { ownerRows, exactOwners, ownerConflicts, sourceFacts };
  }

  /** Inputs have already crossed the provider's trusted channel. Page hints never assign their own proof type. */
  function resolveInspectionEvidence(input = {}) {
    const scope = normalizeInspectionScope(input.scope);
    const result = {
      version: 1,
      scope: scope ?? null,
      owner: { status: 'unavailable', component: null, evidence: [] },
      source: { status: 'unavailable', refs: [] },
      enclosing: [],
      facts: [],
      candidates: [],
      conflicts: [],
      unavailable: [],
      limits: { truncated: false, reasons: [] },
    };
    const notice = (dimension, reason) => ({
      dimension,
      reason,
      ...(noticeLabels[reason] ? { label: noticeLabels[reason] } : {}),
    });
    if (input.version !== 1) {
      result.unavailable.push(notice('all', 'unsupported-evidence-version'));
      return result;
    }
    if (!scope) {
      result.unavailable.push(notice('all', 'invalid-selection-scope'));
      return result;
    }
    // Files of the sources saved since the page loaded, when the caller knows them (not shown with the result).
    if (Array.isArray(input.changedFiles))
      Object.defineProperty(scope, 'changedFiles', {
        value: new Set(input.changedFiles.slice(0, 4096).map(filePath)),
      });
    // Files the portal serves in another version than the baseline, when the caller knows them.
    if (Array.isArray(input.servedDiffers))
      Object.defineProperty(scope, 'servedDiffers', {
        value: new Set(input.servedDiffers.slice(0, 4096).map(filePath)),
      });
    const rawRefs = Array.isArray(input.sourceRefs) ? input.sourceRefs : [];
    const refs = rawRefs.slice(0, 128).map(normalizeInspectionSourceRef).filter(Boolean);
    const currentById = new Map(
      (Array.isArray(input.currentSourceRefs) ? input.currentSourceRefs : [])
        .slice(0, 256)
        .map(normalizeInspectionSourceRef)
        .filter(Boolean)
        .map((ref) => [ref.id, ref]),
    );
    const { byId, ambiguousRefs } = buildInspectionRefIndex(refs);
    const rawFacts = [
      ...(Array.isArray(input.facts) ? input.facts : []),
      ...(Array.isArray(input.ownerFacts) ? input.ownerFacts.map((row) => ({ ...row, dimension: 'owner' })) : []),
      ...(Array.isArray(input.contextFacts) ? input.contextFacts.map((row) => ({ ...row, dimension: 'context' })) : []),
    ];
    const facts = normalizeInspectionFacts(input, scope, rawFacts);
    const evidenceOf = (fact) => ({
      id: fact.id,
      kind: fact.proof,
      // A producer's reason is the fact's own meaning (pcf-form-factor-0): it stays the label tools read; the renderer
      // words it for the page or leaves it out.
      label: fact.label ?? fact.reason ?? proofLabels[fact.proof],
    });
    const { ownerRows, exactOwners, ownerConflicts, sourceFacts } = classifyInspectionFacts(facts);
    const ownerConflict = ownerEvidenceConflicts(exactOwners, ownerConflicts);
    applyOwnerStatus(ownerRows, exactOwners, ownerConflict, input, result, evidenceOf, notice);
    addOwnerCandidates(ownerRows, result);

    // Retain candidate/stale definition links as such. Only an independently
    // exact current owner can promote a matching definition to exact source.
    const sourceRows = buildInspectionSourceRows(sourceFacts, byId, currentById, ambiguousRefs, scope, result.owner);
    const exactSources = sourceRows.filter((row) => row.status === 'exact');
    const sourceConflict = inspectionSourceConflict(sourceRows, exactSources, facts, refKey);
    applyInspectionSourceStatus(sourceRows, exactSources, sourceConflict, result, notice);
    result.source.refs = inspectionSourceRefs(sourceRows, sourceConflict, refKey, unique);
    appendRelatedInspectionFacts(facts, result, evidenceOf, [byId, currentById, ambiguousRefs, scope]);
    result.candidates = unique(result.candidates, (row) => componentKey(row.component) + '\0' + row.status);
    result.enclosing = unique(result.enclosing, (row) => componentKey(row.component) + '\0' + row.relationship);
    // Context names each component and relation once (a provider repeats them per enclosing region) and never the
    // selected element's own component. A component Contained in also names stays: it is the page's context too.
    const ownerKey = componentKey(result.owner.component);
    result.facts = unique(
      result.facts.filter(
        (row) =>
          !row.component ||
          componentKey(row.component) !== ownerKey ||
          !['contains', 'identity'].includes(row.relationship),
      ),
      // Without a component, a context is its file and place: two templates that each included the element are two
      // rows, even though they share a label.
      (row) =>
        row.component
          ? componentKey(row.component) + '\0' + row.relationship
          : JSON.stringify([
              row.label ?? null,
              (row.refs ?? []).map((ref) => ref.sourceKey ?? ref.key ?? ref.id),
              row.region ? [row.region.start, row.region.end] : null,
            ]),
    );
    sortInspectionEnclosing(result);
    applyInspectionLimits(input, rawRefs, rawFacts, result);
    appendInspectionUnavailable(result, notice);
    return result;
  }
  return Object.freeze({
    normalizeInspectionScope,
    compareInspectionScopes,
    normalizeInspectionSourceRef,
    resolveInspectionEvidence,
  });
}

export const { normalizeInspectionScope, normalizeInspectionSourceRef, resolveInspectionEvidence } =
  inspectionEvidenceRuntime();
